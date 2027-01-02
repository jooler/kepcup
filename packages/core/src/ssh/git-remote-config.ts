/**
 * 配置化 git remote 名 → URL 的解析（D152 SSH 围栏的补充，docs/design/65-ssh-ops.md §10.2）。
 *
 * 围栏是纯文本判决，读不到 `.git/config`；但 `git push origin` / `git fetch` 这类命令的
 * 远端是配置化名字。网关在**执行命令的 cwd** 上建一个 resolver：读该仓库的本地 git
 * 配置，把名字解析成 URL 列表，再交回给 `ssh/fence.ts` 的判决决定放行还是拒绝。
 *
 * 安全取舍（都为 fail-closed）：
 * - 只读文件（`readFileSync`），不跑任何 git 子进程，不执行 shell；
 * - 本地配置出现 `core.sshCommand`、`url.*.insteadOf` / `pushInsteadOf`、`include` /
 *   `includeIf` 时整份解析作废（返回 null → 拒绝）：这些配置能在运行时把 GitHub URL 重写
 *   成别的主机，或改变实际执行的 ssh 程序；
 * - 远端定义只认本地仓库配置；解析不出（不在 git 仓库里 / remote 不存在 / 配置损坏）返回
 *   null，调用方拒绝；
 * - 全局 / 系统 git 配置不参与远端定义解析（用户自己的配置，不在本围栏威胁模型内；见
 *   65-ssh-ops.md §10.4 残余风险）。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import type { GitRemoteDirection, GitRemoteResolver } from './fence.js';

interface GitConfigEntry {
  /** 小写化的 section 名（`remote` / `branch` / `core` / `url` / `include` / `includeif` …）。 */
  section: string;
  /** section 的小节名（`[remote "origin"]` → `origin`）；没有小节时为 null。 */
  subsection: string | null;
  /** 小写化的 key。 */
  key: string;
  value: string;
}

interface ParsedGitRemoteConfig {
  /** 配置里有能改写传输 / 执行程序的设置 → 一律不解析。 */
  disqualified: boolean;
  /** remote 名 → `remote.<name>.url`（按出现顺序）。 */
  remoteUrls: Map<string, string[]>;
  /** remote 名 → `remote.<name>.pushurl`。 */
  remotePushUrls: Map<string, string[]>;
  /** `remote.pushDefault`。 */
  pushDefault: string | null;
  /** branch 名（`refs/heads/` 之后的部分）→ remote / pushRemote。 */
  branchRemote: Map<string, string>;
  branchPushRemote: Map<string, string>;
}

/** 与 `bash-parser` 无关的极简 git config 解析：只取需要的键，其余忽略。 */
function parseGitConfig(text: string): GitConfigEntry[] {
  const entries: GitConfigEntry[] = [];
  let section: string | null = null;
  let subsection: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripConfigComment(rawLine).trim();
    if (line.length === 0) continue;
    const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]$/.exec(line);
    if (header !== null) {
      section = header[1]!.toLowerCase();
      subsection = header[2] !== undefined ? unescapeConfigValue(header[2]) : null;
      continue;
    }
    if (section === null) continue;
    const eq = line.indexOf('=');
    const key = (eq === -1 ? line : line.slice(0, eq)).trim().toLowerCase();
    if (key.length === 0) continue;
    const rawValue = eq === -1 ? 'true' : line.slice(eq + 1).trim();
    entries.push({ section, subsection, key, value: unescapeConfigValue(rawValue) });
  }
  return entries;
}

/** 去掉行尾注释（`#` / `;`），引号内的不算。 */
function stripConfigComment(line: string): string {
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"' && line[i - 1] !== '\\') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && (ch === '#' || ch === ';')) return line.slice(0, i);
  }
  return line;
}

function unescapeConfigValue(value: string): string {
  let result = value;
  if (result.startsWith('"') && result.endsWith('"') && result.length >= 2) {
    result = result.slice(1, -1);
  }
  return result
    .replace(/\\([\\"nt])/g, (_match, ch: string) => {
      if (ch === 'n') return '\n';
      if (ch === 't') return '\t';
      return ch;
    })
    .trim();
}

function loadRemoteConfig(configTexts: readonly string[]): ParsedGitRemoteConfig {
  const config: ParsedGitRemoteConfig = {
    disqualified: false,
    remoteUrls: new Map(),
    remotePushUrls: new Map(),
    pushDefault: null,
    branchRemote: new Map(),
    branchPushRemote: new Map(),
  };
  const append = (map: Map<string, string[]>, key: string, value: string): void => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [value]);
    else list.push(value);
  };
  for (const text of configTexts) {
    for (const entry of parseGitConfig(text)) {
      const { section, subsection, key, value } = entry;
      // Anything that can rewrite the transport or swap the ssh program disqualifies
      // the whole resolution (fail-closed).
      if (section === 'core' && key === 'sshcommand') config.disqualified = true;
      if (section === 'url' && (key === 'insteadof' || key === 'pushinsteadof')) {
        config.disqualified = true;
      }
      if (section === 'include' || section.startsWith('includeif')) config.disqualified = true;
      if (section === 'remote' && subsection === null && key === 'pushdefault') {
        config.pushDefault = value;
        continue;
      }
      if (section === 'remote' && subsection !== null) {
        if (key === 'url') append(config.remoteUrls, subsection, value);
        if (key === 'pushurl') append(config.remotePushUrls, subsection, value);
        continue;
      }
      if (section === 'branch' && subsection !== null) {
        if (key === 'remote') config.branchRemote.set(subsection, value);
        if (key === 'pushremote') config.branchPushRemote.set(subsection, value);
      }
    }
  }
  return config;
}

/** Locate the repository git directory for `cwd` (walks up like git does). */
function findGitDir(cwd: string): string | null {
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 50; depth += 1) {
    const candidate = path.join(dir, '.git');
    try {
      const stats = statSync(candidate);
      if (stats.isDirectory()) return candidate;
      if (stats.isFile()) {
        const text = readFileSync(candidate, 'utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(text);
        return match !== null ? path.resolve(dir, match[1]!.trim()) : null;
      }
    } catch {
      // Not here: keep walking up.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function readTextFile(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function currentBranch(gitDir: string): string | null {
  const head = readTextFile(path.join(gitDir, 'HEAD'));
  if (head === null) return null;
  const match = /^ref:\s*refs\/heads\/(.+)$/m.exec(head.trim());
  return match !== null ? match[1]!.trim() : null;
}

function readRepositoryConfig(gitDir: string): ParsedGitRemoteConfig | null {
  let commonDir = gitDir;
  const commonDirFile = readTextFile(path.join(gitDir, 'commondir'));
  if (commonDirFile !== null && commonDirFile.trim().length > 0) {
    commonDir = path.resolve(gitDir, commonDirFile.trim());
  }
  const texts: string[] = [];
  const main = readTextFile(path.join(commonDir, 'config'));
  if (main !== null) texts.push(main);
  // extensions.worktreeConfig: per-worktree config file lives next to HEAD.
  const worktree = readTextFile(path.join(gitDir, 'config.worktree'));
  if (worktree !== null) texts.push(worktree);
  if (texts.length === 0) return null;
  return loadRemoteConfig(texts);
}

/**
 * Build a lazy resolver for the repository containing `cwd`. The filesystem is only
 * touched on the first lookup (a non-git command pays nothing). Returns `undefined`
 * when there is no cwd to resolve against.
 */
export function createGitRemoteResolver(cwd: string | null | undefined): GitRemoteResolver | undefined {
  if (cwd === null || cwd === undefined || cwd.length === 0) return undefined;
  let loaded: { config: ParsedGitRemoteConfig | null; gitDir: string | null } | null = null;
  const load = (): { config: ParsedGitRemoteConfig | null; gitDir: string | null } => {
    if (loaded !== null) return loaded;
    const gitDir = findGitDir(cwd);
    const config = gitDir !== null ? readRepositoryConfig(gitDir) : null;
    loaded = { config, gitDir };
    return loaded;
  };
  return (remote: string | null, direction: GitRemoteDirection): readonly string[] | null => {
    const { config, gitDir } = load();
    if (config === null || gitDir === null || config.disqualified) return null;
    let name = remote;
    if (name === null) {
      const branch = currentBranch(gitDir);
      const branchRemote = branch !== null ? (config.branchRemote.get(branch) ?? null) : null;
      const branchPushRemote =
        branch !== null ? (config.branchPushRemote.get(branch) ?? null) : null;
      if (direction === 'push') {
        name = config.pushDefault ?? branchPushRemote ?? branchRemote ?? 'origin';
      } else {
        name = branchRemote ?? 'origin';
      }
    }
    if (name.length === 0) return null;
    if (direction === 'push') {
      const pushUrls = config.remotePushUrls.get(name);
      if (pushUrls !== undefined && pushUrls.length > 0) return pushUrls;
    }
    const urls = config.remoteUrls.get(name);
    return urls !== undefined && urls.length > 0 ? urls : null;
  };
}
