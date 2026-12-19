import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import type { Repository } from 'es-git';
import { WORKDIR_CONTEXT_MAX_ENTRIES, WORKDIR_CONTEXT_TOKEN_BUDGET } from '@kepcup/shared';

import { truncateToBudget } from '../agent/tokens.js';

/**
 * `<workdir>` context section (docs/design/08-workdir.md "上下文注入"):
 * path, a two-level top-of-tree listing that respects `.gitignore` (verdicts
 * come from the shadow repo's libgit2), the workdir's own git status (read
 * through es-git, never written) and the root `AGENTS.md` (preferred) /
 * `CLAUDE.md`.
 */

export interface WorkdirContextInput {
  path: string;
  budget: number;
  /** libgit2 ignore verdict (shadow repo); null = no ignore filtering. */
  isIgnored: ((relativePath: string) => boolean) | null;
  /**
   * 工作目录约定文件中由外部智能体自己读取的（D72 `provider.agentSideConfigFiles`，
   * 如 Codex 的 `AGENTS.md`）：不再重复注入；其余候选照常注入。
   */
  skipGuideFiles?: readonly string[];
  /** 主工作目录路径（正常对话与 `path` 相同；worktree 隔离任务传原主目录）。 */
  primaryPath?: string;
  /** `path` 是隔离目录（worktree 任务）：列出隔离目录为主执行根，主工作目录只读参考。 */
  isolated?: boolean;
  /** 其它已绑定工作目录（仅列路径/名称；权限与保护规则各自独立，不展开结构）。 */
  otherWorkdirs?: ReadonlyArray<{ path: string; name: string; available: boolean }>;
}

export interface WorkdirContextSection {
  title: string;
  body: string;
}

/** Two-level, `.gitignore`-aware listing (capped). */
export function topTwoLevels(
  workdirPath: string,
  isIgnored: WorkdirContextInput['isIgnored'],
  maxEntries = WORKDIR_CONTEXT_MAX_ENTRIES,
): string[] {
  const ignored = (relative: string): boolean => {
    if (isIgnored === null) return false;
    try {
      return isIgnored(relative);
    } catch {
      return false;
    }
  };
  const entries: string[] = [];
  let rootNames: string[];
  try {
    rootNames = readdirSync(workdirPath).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
  for (const name of rootNames) {
    if (entries.length >= maxEntries) break;
    if (name === '.git') continue;
    const full = path.join(workdirPath, name);
    let isDir: boolean;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (ignored(isDir ? `${name}/` : name)) continue;
    entries.push(isDir ? `${name}/` : name);
    if (!isDir) continue;
    let children: string[];
    try {
      children = readdirSync(full).sort((a, b) => a.localeCompare(b));
    } catch {
      continue;
    }
    let added = 0;
    for (const child of children) {
      if (entries.length >= maxEntries || added >= 20) break;
      let childIsDir: boolean;
      try {
        childIsDir = statSync(path.join(full, child)).isDirectory();
      } catch {
        continue;
      }
      if (ignored(`${name}/${child}${childIsDir ? '/' : ''}`)) continue;
      entries.push(`  ${child}${childIsDir ? '/' : ''}`);
      added += 1;
    }
  }
  return entries;
}

export interface WorkdirGitStatus {
  branch: string | null;
  dirtyCount: number;
  headSummary: string | null;
  /** 快照采集时间（ms）。派单快照是参考值，模型应以实测为准。 */
  collectedAt: number;
}

/**
 * 任务派发摩擦①：把 git 状态渲染成带「快照 / 采集时间 / 以实测为准」的句子，
 * 不再当成事实陈述——避免任务为陈旧计数花大量轮次做防御性核验。
 */
export function formatGitStatusLine(git: WorkdirGitStatus): string {
  const branch = git.branch !== null ? `分支 ${git.branch}` : '（游离 HEAD）';
  const dirty = git.dirtyCount > 0 ? `${git.dirtyCount} 个文件有未提交改动` : '工作区干净';
  const head = git.headSummary !== null ? `，最新提交：${git.headSummary}` : '';
  // The snapshot time is UTC (ISO `Z`); label it so the model does not read it
  // as local time while the rest of the prompt renders the user's zone.
  const collectedAt = `${new Date(git.collectedAt).toISOString()}（UTC）`;
  return `git 状态（快照 · 采集于 ${collectedAt} · 以 git status --porcelain 实测为准）：${branch}，${dirty}${head}`;
}

/** Reads the workdir's own git repo (read-only); null when not a repo. */
export async function workdirGitStatus(workdirPath: string): Promise<WorkdirGitStatus | null> {
  const dotGit = path.join(workdirPath, '.git');
  if (!existsSync(dotGit)) return null;
  const { openRepository } = await import('es-git');
  let repo: Repository;
  try {
    repo = await openRepository(dotGit);
  } catch {
    return null;
  }
  try {
    let branch: string | null = null;
    let headSummary: string | null = null;
    try {
      const head = repo.head();
      branch = head.name()?.replace('refs/heads/', '') ?? null;
      const target = head.target();
      if (target !== null) headSummary = repo.getCommit(target).summary();
    } catch {
      // Unborn HEAD.
    }
    const dirtyCount = drainStatuses(repo).length;
    return { branch, dirtyCount, headSummary, collectedAt: Date.now() };
  } catch {
    return null;
  }
}

function drainStatuses(repo: Repository): string[] {
  const paths: string[] = [];
  const statuses = repo.statuses();
  for (let i = 0; i < Number(statuses.len()); i++) {
    const entry = statuses.get(i);
    if (entry !== null) paths.push(entry.path());
  }
  return paths;
}

/** Builds the `<workdir>` prompt section, or null when there is no workdir. */
export async function buildWorkdirSection(
  input: WorkdirContextInput,
): Promise<WorkdirContextSection | null> {
  const { path: workdirPath, budget } = input;
  const primaryPath = input.primaryPath ?? workdirPath;
  const isolated = input.isolated === true && primaryPath !== workdirPath;
  const lines: string[] = isolated
    ? [
        `工作目录（隔离目录，本次任务在此执行）：${workdirPath}`,
        `主工作目录：${primaryPath}（只读参考；改动在任务结束后应用到主工作目录）`,
        '文件工具与命令默认在此隔离目录中执行。',
      ]
    : [`主工作目录：${workdirPath}`, '文件工具与命令默认在此主工作目录下执行。'];

  const entries = topTwoLevels(workdirPath, input.isIgnored);
  lines.push(
    entries.length > 0
      ? `顶层结构（两层，遵守 .gitignore）：\n${entries.join('\n')}`
      : '顶层结构：（空）',
  );

  const git = await workdirGitStatus(workdirPath);
  if (git !== null) {
    lines.push(formatGitStatusLine(git));
  }

  // Agents that read some guide themselves skip it (D72); the next candidate
  // is still injected — intended: e.g. Codex reads AGENTS.md but not
  // CLAUDE.md, so a workdir with both still shows Codex its CLAUDE.md here.
  const guideName = ['AGENTS.md', 'CLAUDE.md']
    .filter((name) => !(input.skipGuideFiles ?? []).includes(name))
    .find((name) => existsSync(path.join(workdirPath, name)));
  if (guideName !== undefined) {
    try {
      const raw = readFileSync(path.join(workdirPath, guideName), 'utf8');
      lines.push(`${guideName} 内容（工作目录约定，必须遵守）：\n${raw}`);
    } catch {
      // unreadable guide — skip
    }
  }

  const others = input.otherWorkdirs ?? [];
  if (others.length > 0) {
    lines.push(
      '其它工作目录（已绑定本对话，与主工作目录权限各自独立：读取按各自保护规则，写入需先取得对应目录的写入租约；需要任务在其中执行时，start_task 的 cwd 可指定该目录路径）：',
      ...others.map((dir) => `- ${dir.name}：${dir.path}${dir.available ? '' : '（不可用）'}`),
    );
  }

  const truncated = truncateToBudget(lines.join('\n'), budget);
  return {
    title: 'workdir',
    body: truncated.truncated ? `${truncated.text}\n（已截断）` : truncated.text,
  };
}

/** Budget used for the section (kept next to its builder). */
export const WORKDIR_SECTION_BUDGET = WORKDIR_CONTEXT_TOKEN_BUDGET;
